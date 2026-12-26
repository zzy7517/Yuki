import { workspaceFile, type WorkspaceOp } from "@yuki/reposcan/workspace-file";
import {
  defaultExec,
  workspaceDiff,
  workspaceDiffBatch,
  workspacePullRequest,
  workspacePullRequestDetails,
  workspaceStatus,
  type WorkspaceDiffBatchReply,
  type WorkspaceDiffBatchRequest,
  type WorkspaceDiffReply,
  type WorkspaceDiffRequest,
  type WorkspaceOpsDeps,
  type WorkspacePullRequestDetailsReply,
  type WorkspacePullRequestDetailsRequest,
  type WorkspacePullRequestReply,
  type WorkspacePullRequestRequest,
  type WorkspaceStatusReply,
  type WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
/*
 * What the daemon does on its machine besides owning sessions: the places of a machine as
 * `@yuki/places` answers them (list, resolve, make a directory, clone, search), by the same rules
 * as on the host's own machine since it is the same code; the repositories of a folder and of a
 * directory by the markers (`@yuki/reposcan`, as the host reads them); git for whatever the
 * host's own rules ask of it (a clone's target, a new repository's first commit); a task's
 * worktree, by the rules of `@yuki/reposcan` (`worktree.ts` and `cleanup.ts` there), the same
 * the host applies on its own machine — made, read (what it holds, and what its removal would
 * lose), taken away as the host's cleanup asks, and the ones under the root that no task claims;
 * and what oar finds installed, for a page to pick a runtime from. Git is asked here in a child
 * process — for a worktree too, as for the host's rules — in `@yuki/reposcan`'s `gitEnv`: no
 * variable of the machine's environment that names another repository (the login shell's may, a
 * wrapper of the user's exporting `GIT_DIR`), and nothing that could prompt.
 *
 * Every process starts with the daemon's environment: the minimal one the host started it with,
 * and all that the login shell set (`login-env.ts`) — a coding CLI is signed in, and pointed at
 * its model, by what the user's files export. The SSH session the daemon was started from is not
 * in it (the host starts it with a clean environment, and the login shell is asked from there),
 * so no CLI inherits that session's variables.
 */
import type {
  IsolatedProfileRuntime,
  MachinePlaceOp,
  MachinePlaceReply,
  NestedScan,
  RustHostProbe,
} from "@yuki/client-contracts";
import {
  isIsolatedProfileRuntime,
  isSubscriptionSource,
} from "@yuki/client-contracts";
import { Places } from "@yuki/places";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  type AvailableInstallation,
  type InstallationSnapshot,
  type ListModelsResult,
  type Runtime,
} from "@botiverse/oar";
import {
  createLayerGuard,
  DepsTidy,
  depsRoot,
  type GitRunner,
  gitEnv,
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
  markerRoot,
  markedRepository,
  prepareDeps,
  prepareProjectWorkspace,
  type ProjectWorkspace,
  prepareWorktree,
  removeDeadWorktree,
  scanNested,
  takeAwayWorktree,
  WorktreeFailure,
} from "@yuki/reposcan";
import type { LoginShellCapture } from "../login-env";
import {
  nodeProjectFilesFs,
  workspaceFilesFs,
  type ProjectFilesOp,
  walkProjectFiles,
} from "@yuki/reposcan/project-files";
import { runProgram } from "../run";
import {
  accountUsageOf,
  AgentProfileStore,
  isValidProfileId,
  magpieCards,
  offered,
  ProfileRemovedError,
  ProfileStorageError,
  RuntimeAdmin,
  type AccountRead,
  type Registry,
} from "@yuki/runtimes";
import {
  detectRustAcceleration,
  installRustAcceleration,
  rollbackRustAcceleration,
  RustAccelerationError,
  uninstallRustAcceleration,
  updateRustAcceleration,
} from "../rust-acceleration";
import type { Paths } from "../self";
import { artifactPullChunk, artifactWriteWorkspace } from "./artifacts";
import { badRequest, Refused } from "./errors";
import {
  ErrorCode,
  type ArtifactPullChunkReply,
  type ArtifactPullChunkRequest,
  type ArtifactWriteWorkspaceReply,
  type ArtifactWriteWorkspaceRequest,
  type RemoteProfileRef,
  type ReplyOf,
} from "@yuki/remote-protocol";

/** How long a git the host asks of has, and the most it may say. */
const GIT_MS = 20_000;
const GIT_MS_MAX = 10 * 60_000;
const GIT_STDOUT = 1024 * 1024;
const GIT_STDERR = 64 * 1024;

/** How long git has for one question of a worktree. */
const WORKTREE_MS = 60_000;

interface GitRun {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly limitMs?: number | undefined;
}

interface GitAnswer {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly tooMuch: boolean;
  /** There is no git on this machine. */
  readonly missing: boolean;
  readonly ms: number;
}

export interface Services {
  readonly paths: Paths;
  readonly registry: Registry;
  readonly profiles: AgentProfileStore;
  readonly login: LoginShellCapture;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  places(
    callId: string,
    op: MachinePlaceOp | ProjectFilesOp | WorkspaceOp,
    hooks: { emit?: (event: unknown) => void },
  ): Promise<MachinePlaceReply>;
  cancelPlace(callId: string): boolean;
  projectWorkspace(
    projectId: string,
    directories: unknown,
  ): Promise<ProjectWorkspace>;
  reposScan(path: unknown): Promise<NestedScan>;
  reposRoot(
    path: unknown,
  ): Promise<{ root: string | null; repository: boolean }>;
  git(git: GitRun): Promise<GitAnswer>;
  workspaceStatus(req: WorkspaceStatusRequest): Promise<WorkspaceStatusReply>;
  workspaceDiff(req: WorkspaceDiffRequest): Promise<WorkspaceDiffReply>;
  workspaceDiffBatch(
    req: WorkspaceDiffBatchRequest,
  ): Promise<WorkspaceDiffBatchReply>;
  workspacePullRequest(
    req: WorkspacePullRequestRequest,
  ): Promise<WorkspacePullRequestReply>;
  workspacePullRequestDetails(
    req: WorkspacePullRequestDetailsRequest,
  ): Promise<WorkspacePullRequestDetailsReply>;
  /**
   * A task's worktree on this machine, by the rules of `@yuki/reposcan` as the host applies
   * them on its own: `worktree.create`, `worktree.remove`, `worktree.list`, and what the cleanup
   * asks — `worktree.inspect` (what one holds), `worktree.leftovers` (those under the root that
   * no task claims) and `worktree.removeDead` (one of those whose repository is gone).
   */
  worktree(method: string, params: Record<string, unknown>): Promise<unknown>;
  inventory(runtimeId: string): Promise<ReplyOf<"runtime.inventory">>;
  commands(
    runtimeId: string,
    installation: unknown,
    cwd: unknown,
  ): Promise<ReplyOf<"runtime.commands">>;
  skills(
    runtimeId: string,
    installation: unknown,
    cwd: unknown,
  ): Promise<ReplyOf<"runtime.skills">>;
  mcpServers(
    runtimeId: string,
    installation: unknown,
    cwd: unknown,
  ): Promise<ReplyOf<"runtime.mcpServers">>;
  tools(
    runtimeId: string,
    installation: unknown,
    cwd: unknown,
  ): Promise<ReplyOf<"runtime.tools">>;
  models(runtimeId: string, installation: unknown): Promise<ListModelsResult>;
  admin(
    runtimeId: string,
    request: unknown,
    profile?: RemoteProfileRef,
  ): Promise<ReplyOf<"runtime.admin">>;
  profilePrepare(
    runtimeId: string,
    profileId: string,
    sharedHostAssets?: boolean,
  ): Promise<{ readonly ready: true }>;
  profileRemove(
    runtimeId: string,
    profileId: string,
    force?: boolean,
  ): Promise<{
    readonly removed: boolean;
    readonly credentialsCleared: boolean;
    readonly cleanupStatus: "cleared" | "unverified" | "failed";
  }>;
  closeAdmin(): void;
  evictKeptDeps(now?: number): Promise<void>;
  /** One runtime's plan allowance, read here where its sign-in is; nothing is written. */
  magpieCards: typeof magpieCards;
  accountUsage(
    runtimeId: string,
    timeoutMs: unknown,
    profile?: RemoteProfileRef,
  ): Promise<AccountRead>;
  authStatus(
    runtimeId: string,
    installation: unknown,
  ): Promise<ReplyOf<"runtime.authStatus">>;
  /** What the daemon has under way for `daemon.status`. */
  placesRunning(): string[];
  rustStatus(checkLatest?: boolean): Promise<RustHostProbe>;
  rustInstall(version?: string): Promise<RustHostProbe>;
  rustUpdate(
    version?: string,
  ): Promise<{ probe: RustHostProbe; changed: boolean }>;
  rustRollback(version?: string): Promise<RustHostProbe>;
  rustUninstall(removeCache?: boolean): Promise<RustHostProbe>;
  artifactPullChunk(
    req: ArtifactPullChunkRequest,
  ): Promise<ArtifactPullChunkReply>;
  artifactWriteWorkspace(
    req: ArtifactWriteWorkspaceRequest,
  ): Promise<ArtifactWriteWorkspaceReply>;
}

export interface ServiceOptions {
  readonly paths: Paths;
  readonly login: LoginShellCapture;
  /** Base environment combined with `login.overlay` without mutating `process.env`. Defaults to `process.env`. */
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
  /** A module of runtimes to add to oar's own (a test's scripted CLI); given the oar namespace, returning runtimes. */
  readonly withRuntimes?: string | undefined;
  /** Runtime offering build flavor: `"remote"` omits Pi SDK; `"host"` includes all local runtimes. */
  readonly build?: "host" | "remote" | undefined;
  /** Optional pre-built runtime registry (used by local daemon tests with scripted runtimes). */
  readonly registry?: Registry | undefined;
  /** Where a line about the work goes (the daemon's log). Nothing here fails a request because of one. */
  readonly warn?: ((message: string) => void) | undefined;
  readonly oar: typeof import("@botiverse/oar");
  readonly kernel: typeof import("@botiverse/oar/kernel");
}

/** The directory asked of, absolute: a relative one is this process's, which is nobody's. */
function directory(raw: unknown, name: string): string {
  const path = typeof raw === "string" ? raw : "";
  if (!isAbsolute(path)) throw badRequest(`${name} must be an absolute path`);
  return path;
}

/** A directory the call may name: absent is undefined, and anything else is the directory's own complaint. */
function maybeDirectory(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  return directory(raw, name);
}

/** A switch the call may set: absent is false. */
const flag = (raw: unknown): boolean => raw === true;

export async function makeServices(options: ServiceOptions): Promise<Services> {
  const { paths, login } = options;
  const layerGuard = createLayerGuard();
  const warn =
    options.warn ?? ((message: string) => console.warn(`[remote] ${message}`));
  // Combine base environment and login-shell overlay into an explicit snapshot without mutating process.env.
  const daemonEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    ...login.overlay,
  };

  let extra: Runtime[] = [];
  if (options.withRuntimes !== undefined && options.withRuntimes !== "") {
    // The host's own choice of file, on the user's machine: a CommonJS module exporting a
    // function of the oar namespace. (`import.meta.url` is this file's URL in the sources, and
    // the build gives the bundle the same for its own path.)
    const loaded = createRequire(import.meta.url)(
      options.withRuntimes,
    ) as (names: {
      oar: typeof import("@botiverse/oar");
      kernel: typeof import("@botiverse/oar/kernel");
    }) => Runtime[] | Promise<Runtime[]>;
    extra = await loaded({ oar: options.oar, kernel: options.kernel });
  }
  // What this machine offers: oar's, less the SDKs this build leaves out, plus Cursor CLI and
  // whatever the host handed in (`--with-runtimes`).
  const offer = offered({
    build: options.build ?? "remote",
    extra,
    ...(options.registry === undefined ? {} : { registry: options.registry }),
  });
  const registry = offer.registry;
  const admin = new RuntimeAdmin();
  const profiles = new AgentProfileStore(paths.agentProfiles, {
    hostHomeDir: daemonEnv.HOME ?? homedir(),
    inheritedEnv: () => daemonEnv,
  });
  const parseProfileTarget = (
    runtimeId: string,
    profileId: string,
  ): IsolatedProfileRuntime => {
    if (!isIsolatedProfileRuntime(runtimeId)) {
      throw badRequest(
        `Runtime ${runtimeId} does not support account profiles`,
      );
    }
    if (!isValidProfileId(profileId)) {
      throw badRequest("Invalid profileId");
    }
    return runtimeId;
  };
  const wrapProfileError = (error: unknown): never => {
    if (
      error instanceof ProfileStorageError ||
      error instanceof ProfileRemovedError
    ) {
      throw new Refused(ErrorCode.runtime_error, error.message);
    }
    throw error;
  };
  const depsTidy = new DepsTidy({ root: depsRoot(paths.worktrees), warn });
  const machine = new Places({
    home: daemonEnv.HOME ?? homedir(),
    os: process.platform,
  });
  const running = new Map<string, AbortController>();

  /** Git's environment: `@yuki/reposcan`'s `gitEnv` over `daemonEnv` (`baseEnv + login.overlay`). */
  const gitEnvironment = (): NodeJS.ProcessEnv => gitEnv(daemonEnv);
  /** Git asked for a task's worktree, the rules of `@yuki/reposcan` reading its answers (`worktree.ts` there). */
  const worktrees: GitRunner = {
    build: "remote",
    async ask(args, cwd) {
      const run = await runProgram("git", ["-C", cwd, ...args], {
        env: gitEnvironment(),
        limitMs: WORKTREE_MS,
      });
      if (run.missing)
        return { ok: false, why: "missing", said: "git could not be run" };
      if (run.timedOut)
        return {
          ok: false,
          why: "timeout",
          said: `git ${args.join(" ")} in ${cwd} did not answer in ${WORKTREE_MS} ms`,
        };
      if (run.tooMuch)
        return {
          ok: false,
          why: "refused",
          said: `git ${args.join(" ")} in ${cwd} exceeded output limit`,
        };
      if (run.code !== 0)
        return {
          ok: false,
          why: "refused",
          ...(run.code === null ? {} : { exitCode: run.code }),
          said:
            run.stderr.trim() ||
            `git ${args.join(" ")} in ${cwd} answered ${run.code}`,
        };
      return { ok: true, stdout: run.stdout };
    },
  };
  const runtimeOf = (runtimeId: unknown): Runtime => {
    const runtime = registry.get(
      typeof runtimeId === "string" ? runtimeId : "",
    );
    if (runtime === undefined)
      throw new Refused(
        ErrorCode.unknown_runtime,
        offer.withheld.get(String(runtimeId))?.say ??
          `no runtime ${String(runtimeId)} on this machine`,
        { runtimes: registry.list().map((each) => each.id) },
      );
    return runtime;
  };

  const inventoryArgs = (
    runtimeId: string,
    kind: "commands" | "skills" | "tools" | "mcpServers",
    installation: unknown,
    cwd: unknown,
  ) => {
    const runtime = runtimeOf(runtimeId);
    if (installation === null || typeof installation !== "object")
      throw badRequest(`${kind} needs the installation`);
    const where = typeof cwd === "string" && cwd !== "" ? cwd : undefined;
    return {
      runtime,
      target: installation as AvailableInstallation,
      options: where === undefined ? {} : { cwd: where },
    };
  };

  const workspaceOpsDeps: WorkspaceOpsDeps = {
    exec: (command, args, cwd, config) =>
      defaultExec(command, args, directory(cwd, "cwd"), config, daemonEnv),
    async git(args, cwd, what, opts) {
      const limit =
        opts?.limitMs === undefined
          ? GIT_MS
          : Math.min(Math.max(opts.limitMs, 100), GIT_MS_MAX);
      const run = await runProgram("git", args, {
        cwd: directory(cwd, "cwd"),
        env: gitEnvironment(),
        limitMs: limit,
        maxStdout: opts?.maxStdout ?? GIT_STDOUT,
        maxStderr: GIT_STDERR,
      });
      if (run.tooMuch)
        return {
          ok: false,
          stdout: "",
          said: `${what}: Git output exceeds the remote limit`,
        };
      if (run.missing)
        return {
          ok: false,
          stdout: "",
          said: `${what}: git is not installed on the host`,
        };
      if (run.code === 0) return { ok: true, stdout: run.stdout, said: "" };
      const said = run.stderr.trim();
      return {
        ok: false,
        stdout: "",
        said:
          said === ""
            ? `${what} (exit ${run.code === null ? "nothing" : run.code})`
            : said,
      };
    },
    warn,
  };

  return {
    paths,
    registry,
    profiles,
    login,
    env: daemonEnv,
    async places(callId, op, hooks) {
      const controller = new AbortController();
      running.set(callId, controller);
      try {
        // A project's files, walked here as the host walks its own (`project-files.ts`): an op of
        // the host's own over `places.serve`, which `@yuki/places` has not.
        if (op.op === "workspace")
          return { ok: true, value: await workspaceFile(op) };
        if (op.op === "files") {
          if (op.limit !== undefined && !Number.isInteger(op.limit))
            throw badRequest(
              "files needs a whole number for its limit, or none",
            );
          return {
            ok: true,
            value: await walkProjectFiles(
              op.confined ? workspaceFilesFs : nodeProjectFilesFs,
              directory(op.path, "path"),
              op.limit,
            ),
          };
        }
        return await machine.serve(op, {
          signal: controller.signal,
          ...(hooks.emit === undefined ? {} : { emit: hooks.emit }),
        });
      } finally {
        running.delete(callId);
      }
    },
    cancelPlace(callId) {
      const controller = running.get(callId);
      if (controller === undefined) return false;
      controller.abort();
      return true;
    },
    async projectWorkspace(projectId, raw) {
      if (!Array.isArray(raw) || new Set(raw).size < 2)
        throw badRequest("project.workspace requires at least two directories");
      const directories = raw.map((path) => directory(path, "directory"));
      try {
        return await prepareProjectWorkspace(
          paths.root,
          projectId,
          directories,
        );
      } catch (error) {
        throw new Refused(ErrorCode.runtime_error, (error as Error).message);
      }
    },
    async reposScan(raw) {
      const path = directory(raw, "path");
      try {
        return await scanNested(path, process.platform);
      } catch (error) {
        throw new Refused(ErrorCode.runtime_error, (error as Error).message);
      }
    },
    async reposRoot(raw) {
      const path = directory(raw, "path");
      return {
        root: await markerRoot(path),
        repository: await markedRepository(path),
      };
    },
    async git(ask) {
      const args = Array.isArray(ask.args)
        ? ask.args.filter((one): one is string => typeof one === "string")
        : [];
      if (args.length === 0 || args.length !== ask.args.length)
        throw badRequest("git.run needs arguments, all strings");
      const limit =
        ask.limitMs === undefined
          ? GIT_MS
          : Math.min(Math.max(ask.limitMs, 100), GIT_MS_MAX);
      const run = await runProgram("git", args, {
        cwd: directory(ask.cwd, "cwd"),
        env: gitEnvironment(),
        limitMs: limit,
        maxStdout: GIT_STDOUT,
        maxStderr: GIT_STDERR,
      });
      return {
        code: run.code,
        stdout: run.stdout,
        stderr: run.stderr,
        timedOut: run.timedOut,
        tooMuch: run.tooMuch,
        missing: run.missing,
        ms: run.ms,
      };
    },
    workspaceStatus: (req) => workspaceStatus(req, workspaceOpsDeps),
    workspaceDiff: (req) => workspaceDiff(req, workspaceOpsDeps),
    workspaceDiffBatch: (req) => workspaceDiffBatch(req, workspaceOpsDeps),
    workspacePullRequest: (req) => workspacePullRequest(req, workspaceOpsDeps),
    workspacePullRequestDetails: (req) =>
      workspacePullRequestDetails(req, workspaceOpsDeps),
    async worktree(method, params) {
      const root =
        typeof params.root === "string" && isAbsolute(params.root)
          ? params.root
          : paths.worktrees;
      try {
        if (method === "worktree.create") {
          const made = await prepareWorktree(worktrees, {
            projectPath: directory(params.projectPath, "projectPath"),
            projectId: String(params.projectId ?? ""),
            number: Number(params.number),
            root,
            ...(params.base === undefined || params.base === null
              ? {}
              : { base: String(params.base) }),
            ...(typeof params.remoteName === "string"
              ? { remoteName: params.remoteName }
              : {}),
            ...(params.defaultBranch === undefined ||
            params.defaultBranch === null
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
          // The dependencies the project installs, cloned from what an earlier task of the same
          // lockfile left rather than installed over again (`deps.ts`), kept beside the worktrees
          // so the clone shares their filesystem. Nothing of it fails the creation: an install this
          // machine cannot do is a line in the daemon's log, and the executor installs as before.
          await prepareDeps({
            projectPath: directory(params.projectPath, "projectPath"),
            worktreePath: made.cwd,
            cacheRoot: depsRoot(paths.worktrees),
            projectId: String(params.projectId ?? ""),
            warn,
          });
          return made;
        }
        if (method === "worktree.layerGuide")
          return await layerGuide(
            paths.worktrees,
            parseLayerPackages(params.packages),
            layerGuard,
          );
        if (method === "worktree.layerfs") {
          const action = params.action;
          if (
            action !== "status" &&
            action !== "install" &&
            action !== "disable"
          )
            throw badRequest("Unknown LayerFS action");
          return await manageLayer(
            paths.worktrees,
            action,
            parseLayerPackages(params.packages),
            undefined,
            undefined,
            layerGuard,
          );
        }
        if (method === "worktree.captureSnapshot")
          return await captureSnapshot(
            directory(params.path, "path"),
            paths.worktrees,
          );
        if (method === "worktree.verifySnapshot") {
          if (!isWorkspaceSnapshot(params.snapshot))
            throw badRequest("Invalid workspace snapshot");
          return {
            mutated: await verifyAndRestoreIfMutated(
              directory(params.path, "path"),
              params.snapshot,
              paths.worktrees,
            ),
          };
        }
        if (method === "worktree.layerLimit") {
          const maxWorkspaces = params.maxWorkspaces;
          if (
            typeof maxWorkspaces !== "number" ||
            !Number.isInteger(maxWorkspaces)
          )
            throw badRequest("maxWorkspaces must be an integer");
          return await setLayerMaxWorkspaces(paths.worktrees, maxWorkspaces);
        }
        if (method === "worktree.unmountLayer") {
          return await unmountLayer(directory(params.path, "path"), root);
        }
        if (method === "worktree.checkpoint") {
          const saved = await checkpointWorkspace(
            directory(params.path, "path"),
            paths.worktrees,
          );
          return { saved };
        }
        if (method === "worktree.inspect")
          // What the worktree holds, by the rules of `@yuki/reposcan`'s `cleanup.ts`: the
          // same read as on the host's own machine, of the files that are on this one.
          return await inspectWorktree(worktrees, {
            path: directory(params.path, "path"),
            projectPath: maybeDirectory(params.projectPath, "projectPath"),
            ...(params.base === undefined || params.base === null
              ? {}
              : { base: String(params.base) }),
          });
        if (method === "worktree.remove") {
          // The rule's own word for one kept (`kept`, `WorktreeTaking`), as the host reads it at
          // home. It was `unclean` here, a word of an earlier copy of the rule, turned back by the
          // host: two words for one outcome, where a host speaks only with the program of its
          // own build and needs none of them translated.
          const taken = await takeAwayWorktree(worktrees, {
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
          });
          // What became of the branch is said only where it was asked for.
          return taken.result === "removed" && params.deleteBranch === true
            ? taken
            : { result: taken.result };
        }
        if (method === "worktree.list")
          return {
            worktrees: await listWorktrees(
              worktrees,
              directory(params.projectPath, "projectPath"),
              root,
            ),
          };
        if (method === "worktree.leftovers") {
          return await worktreeInventory(
            root,
            Array.isArray(params.claimed)
              ? params.claimed.filter(
                  (one): one is string => typeof one === "string",
                )
              : [],
          );
        }
        if (method === "worktree.removeDead") {
          // A leftover whose repository is gone goes as plain files, and only one git cannot
          // read: asked of it again here, so that nothing git can speak of is removed unread.
          const path = directory(params.path, "path");
          const read = await inspectWorktree(worktrees, { path });
          if (read.state !== "unreadable")
            throw badRequest(
              read.state === "missing"
                ? "there is no such directory"
                : "git reads this worktree: it is not removed as plain files",
            );
          await removeDeadWorktree(root, path);
          return { removed: true };
        }
      } catch (error) {
        if (error instanceof WorktreeFailure)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            said: error.said,
          });
        throw error;
      }
      throw badRequest(`no method ${method}`);
    },
    async inventory(runtimeId) {
      const runtime = runtimeOf(runtimeId);
      const installation: InstallationSnapshot | undefined =
        await runtime.installation?.();
      const available =
        installation?.kind === "available" ? installation : undefined;
      return {
        id: runtime.id,
        brand: runtime.brand,
        execution: runtime.execution,
        placement: runtime.placement,
        ...(runtime.minVersion === undefined
          ? {}
          : { minVersion: runtime.minVersion }),
        ...(runtime.verifiedPlatforms === undefined
          ? {}
          : { verifiedPlatforms: runtime.verifiedPlatforms }),
        installation,
        refusedSessionOptions: runtime.refusedSessionOptions ?? {},
        resumedSessionOptions: runtime.resumedSessionOptions ?? {},
        ...(runtime.mcpToolsListChanged === undefined
          ? {}
          : { mcpToolsListChanged: runtime.mcpToolsListChanged }),
        ...(runtime.manualCompaction === undefined
          ? {}
          : { manualCompaction: runtime.manualCompaction }),
        ...(available === undefined || runtime.sessionCapabilities === undefined
          ? {}
          : { capabilities: runtime.sessionCapabilities(available) }),
        has: {
          listModels: runtime.listModels !== undefined,
          authStatus: runtime.authStatus !== undefined,
          install: runtime.install !== undefined,
          login: runtime.login !== undefined,
        },
      };
    },
    async commands(runtimeId, installation, cwd) {
      const { runtime, target, options } = inventoryArgs(
        runtimeId,
        "commands",
        installation,
        cwd,
      );
      return runtime.commands(target, options);
    },
    async skills(runtimeId, installation, cwd) {
      const { runtime, target, options } = inventoryArgs(
        runtimeId,
        "skills",
        installation,
        cwd,
      );
      return runtime.skills(target, options);
    },
    async mcpServers(runtimeId, installation, cwd) {
      const { runtime, target, options } = inventoryArgs(
        runtimeId,
        "mcpServers",
        installation,
        cwd,
      );
      return runtime.mcpServers(target, options);
    },
    async tools(runtimeId, installation, cwd) {
      const { runtime, target, options } = inventoryArgs(
        runtimeId,
        "tools",
        installation,
        cwd,
      );
      return runtime.tools(target, options);
    },
    async models(runtimeId, installation) {
      const runtime = runtimeOf(runtimeId);
      if (runtime.listModels === undefined)
        throw new Refused(
          ErrorCode.unknown_runtime,
          `no models for ${runtime.id}`,
        );
      return (await runtime.listModels(
        installation as AvailableInstallation,
        {},
      )) as ListModelsResult;
    },
    admin: async (runtimeId, request, profile) => {
      const runtime = runtimeOf(runtimeId);
      if (profile === undefined) return admin.run(runtime, request);
      const iso = parseProfileTarget(runtimeId, profile.id);
      const action =
        typeof request === "object" && request !== null && "action" in request
          ? (request as { action?: unknown }).action
          : undefined;
      if (action === "poll" || action === "answer" || action === "cancel") {
        return admin.run(runtime, request, { profileId: profile.id });
      }
      const prepared = await profiles
        .prepare(iso, profile.id, {
          sharedHostAssets: profile.sharedHostAssets === true,
          scrubProcessInjection: true,
        })
        .catch(wrapProfileError);
      return admin.run(runtime, request, {
        profileId: profile.id,
        env: prepared.env,
      });
    },
    profilePrepare: async (runtimeId, profileId, sharedHostAssets) => {
      const iso = parseProfileTarget(runtimeId, profileId);
      await profiles
        .prepare(iso, profileId, {
          sharedHostAssets: sharedHostAssets === true,
          syncSharedAssets: true,
        })
        .catch(wrapProfileError);
      return { ready: true };
    },
    profileRemove: async (runtimeId, profileId, force) => {
      const iso = parseProfileTarget(runtimeId, profileId);
      await admin.cancelProfile(iso, profileId);
      const runtimeImpl = registry.get(iso);
      return await profiles
        .remove(iso, profileId, {
          ...(runtimeImpl === undefined ? {} : { runtimeImpl }),
          ...(force === true ? { force: true } : {}),
        })
        .catch(wrapProfileError);
    },
    closeAdmin: () => admin.dispose(),
    evictKeptDeps: (now) => depsTidy.evict(now),
    magpieCards,
    accountUsage: async (runtimeId, timeoutMs, profile) => {
      if (!isSubscriptionSource(runtimeId))
        throw badRequest("Unknown subscription source");
      const boundedTimeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
          ? Math.max(1, Math.min(30_000, timeoutMs))
          : 30_000;
      if (profile === undefined) {
        return accountUsageOf(runtimeOf(runtimeId), {
          timeoutMs: boundedTimeout,
        });
      }
      const iso = parseProfileTarget(runtimeId, profile.id);
      const prepared = await profiles
        .prepare(iso, profile.id, {
          syncSharedAssets: false,
          scrubProcessInjection: true,
        })
        .catch(wrapProfileError);
      return accountUsageOf(runtimeOf(runtimeId), {
        timeoutMs: boundedTimeout,
        env: prepared.env,
        isolatedProfile: true,
      });
    },
    async authStatus(runtimeId, installation) {
      const runtime = runtimeOf(runtimeId);
      if (runtime.authStatus === undefined)
        throw new Refused(
          ErrorCode.unknown_runtime,
          `no auth status for ${runtime.id}`,
        );
      return await runtime.authStatus(
        installation as AvailableInstallation,
        {},
      );
    },
    placesRunning: () => [...running.keys()],
    async rustStatus(checkLatest) {
      try {
        return await detectRustAcceleration({
          toolRoot: paths.rustCargoFork,
          env: daemonEnv,
          checkLatest,
        });
      } catch (error) {
        if (error instanceof RustAccelerationError)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            code: error.code,
          });
        throw error;
      }
    },
    async rustInstall(version) {
      try {
        return await installRustAcceleration({
          toolRoot: paths.rustCargoFork,
          env: daemonEnv,
          version,
        });
      } catch (error) {
        if (error instanceof RustAccelerationError)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            code: error.code,
          });
        throw error;
      }
    },
    async rustUpdate(version) {
      try {
        return await updateRustAcceleration({
          toolRoot: paths.rustCargoFork,
          env: daemonEnv,
          version,
        });
      } catch (error) {
        if (error instanceof RustAccelerationError)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            code: error.code,
          });
        throw error;
      }
    },
    async rustRollback(version) {
      try {
        return await rollbackRustAcceleration({
          toolRoot: paths.rustCargoFork,
          env: daemonEnv,
          version,
        });
      } catch (error) {
        if (error instanceof RustAccelerationError)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            code: error.code,
          });
        throw error;
      }
    },
    async rustUninstall(removeCache) {
      try {
        return await uninstallRustAcceleration({
          toolRoot: paths.rustCargoFork,
          env: daemonEnv,
          removeCache,
        });
      } catch (error) {
        if (error instanceof RustAccelerationError)
          throw new Refused(ErrorCode.runtime_error, error.message, {
            code: error.code,
          });
        throw error;
      }
    },
    artifactPullChunk: (req) => artifactPullChunk(req),
    artifactWriteWorkspace: (req) => artifactWriteWorkspace(req),
  };
}
