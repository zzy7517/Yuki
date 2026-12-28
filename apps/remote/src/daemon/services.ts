import { workspaceFile, type WorkspaceOp } from "@yuki/reposcan/workspace-file";
import {
  defaultExec,
  workspaceDiff,
  workspaceDiffBatch,
  workspacePullRequest,
  workspacePullRequestDiff,
  workspacePullRequestDetails,
  workspaceStatus,
  type WorkspaceDiffBatchReply,
  type WorkspaceDiffBatchRequest,
  type WorkspaceDiffReply,
  type WorkspaceDiffRequest,
  type WorkspaceOpsDeps,
  type WorkspacePullRequestDetailsReply,
  type WorkspacePullRequestDetailsRequest,
  type WorkspacePullRequestDiffRequest,
  type WorkspacePullRequestDiffReply,
  type WorkspacePullRequestReply,
  type WorkspacePullRequestRequest,
  type WorkspaceStatusReply,
  type WorkspaceStatusRequest,
} from "@yuki/reposcan/workspace-ops";
/*
 * Machine services share the host's place and repository rules. The worktree handlers use the
 * Git runner built here. Every Git process uses `gitEnv` to strip variables such as GIT_DIR
 * that could redirect it to another repository, and to disable interactive prompts.
 *
 * Every process starts with the daemon's environment: the minimal one the host started it with,
 * and all that the login shell set (`login-env.ts`) — a coding CLI is signed in, and pointed at
 * its model, by what the user's files export. The SSH session the daemon was started from is not
 * in it (the host starts it with a clean environment, and the login shell is asked from there),
 * so no CLI inherits that session's variables.
 */
import {
  type IsolatedProfileRuntime,
  type MachinePlaceOp,
  type MachinePlaceReply,
  type NestedScan,
  type RustHostProbe,
  isIsolatedProfileRuntime,
  isSubscriptionSource,
} from "@yuki/client-contracts";

import { Places } from "@yuki/places";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { availableInstallation, directory } from "./rpc";
import type { WorktreeDeps } from "./worktree-rpc";
import {
  type AvailableInstallation,
  type InstallationSnapshot,
  type ListModelsResult,
  type Runtime,
} from "@botiverse/oar";
import {
  DepsTidy,
  depsRoot,
  type GitRunner,
  gitEnv,
  markerRoot,
  markedRepository,
  prepareProjectWorkspace,
  type ProjectWorkspace,
  scanNested,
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
  workspacePullRequestDiff(
    req: WorkspacePullRequestDiffRequest,
  ): Promise<WorkspacePullRequestDiffReply>;
  readonly worktrees: WorktreeDeps;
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

export async function makeServices(options: ServiceOptions): Promise<Services> {
  const { paths, login } = options;
  const warn =
    options.warn ??
    ((message: string): void => {
      console.warn(`[remote] ${message}`);
    });
  // Combine base environment and login-shell overlay into an explicit snapshot without mutating process.env.
  const daemonEnv: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    ...login.overlay,
  };

  const rustOptions = { toolRoot: paths.rustCargoFork, env: daemonEnv };
  async function rust<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof RustAccelerationError) {
        throw new Refused(ErrorCode.runtime_error, error.message, {
          code: error.code,
        });
      }
      throw error;
    }
  }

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
      if (run.missing) {
        return { ok: false, why: "missing", said: "git could not be run" };
      }
      if (run.timedOut) {
        return {
          ok: false,
          why: "timeout",
          said: `git ${args.join(" ")} in ${cwd} did not answer in ${WORKTREE_MS} ms`,
        };
      }
      if (run.tooMuch) {
        return {
          ok: false,
          why: "refused",
          said: `git ${args.join(" ")} in ${cwd} exceeded output limit`,
        };
      }
      if (run.code !== 0) {
        return {
          ok: false,
          why: "refused",
          ...(run.code === null ? {} : { exitCode: run.code }),
          said:
            run.stderr.trim() ||
            `git ${args.join(" ")} in ${cwd} answered ${run.code}`,
        };
      }
      return { ok: true, stdout: run.stdout };
    },
  };
  const runtimeOf = (runtimeId: unknown): Runtime => {
    const runtime = registry.get(
      typeof runtimeId === "string" ? runtimeId : "",
    );
    if (runtime === undefined) {
      throw new Refused(
        ErrorCode.unknown_runtime,
        offer.withheld.get(String(runtimeId))?.say ??
          `no runtime ${String(runtimeId)} on this machine`,
        { runtimes: registry.list().map((each) => each.id) },
      );
    }
    return runtime;
  };

  const inventoryArgs = (
    runtimeId: string,
    kind: "commands" | "skills" | "tools" | "mcpServers",
    installation: unknown,
    cwd: unknown,
  ) => {
    const runtime = runtimeOf(runtimeId);
    if (installation === null || typeof installation !== "object") {
      throw badRequest(`${kind} needs the installation`);
    }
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
      if (run.tooMuch) {
        return {
          ok: false,
          stdout: "",
          said: `${what}: Git output exceeds the remote limit`,
        };
      }
      if (run.missing) {
        return {
          ok: false,
          stdout: "",
          said: `${what}: git is not installed on the host`,
        };
      }
      if (run.code === 0) {
        return { ok: true, stdout: run.stdout, said: "" };
      }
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
        if (op.op === "workspace") {
          return { ok: true, value: await workspaceFile(op) };
        }
        if (op.op === "files") {
          if (op.limit !== undefined && !Number.isInteger(op.limit)) {
            throw badRequest(
              "files needs a whole number for its limit, or none",
            );
          }
          return {
            ok: true,
            value: await walkProjectFiles(
              op.confined === true ? workspaceFilesFs : nodeProjectFilesFs,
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
      if (controller === undefined) {
        return false;
      }
      controller.abort();
      return true;
    },
    async projectWorkspace(projectId, raw) {
      if (!Array.isArray(raw) || new Set(raw).size < 2) {
        throw badRequest("project.workspace requires at least two directories");
      }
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
      if (args.length === 0 || args.length !== ask.args.length) {
        throw badRequest("git.run needs arguments, all strings");
      }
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
    workspacePullRequestDiff: async (req) => {
      const reply = await workspacePullRequestDiff(req, workspaceOpsDeps);
      return reply;
    },
    workspacePullRequestDetails: (req) =>
      workspacePullRequestDetails(req, workspaceOpsDeps),
    worktrees: { git: worktrees, root: paths.worktrees, warn },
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
      if (runtime.listModels === undefined) {
        throw new Refused(
          ErrorCode.unknown_runtime,
          `no models for ${runtime.id}`,
        );
      }
      return (await runtime.listModels(
        installation as AvailableInstallation,
        {},
      )) as ListModelsResult;
    },
    admin: async (runtimeId, request, profile) => {
      const runtime = runtimeOf(runtimeId);
      if (profile === undefined) {
        return admin.run(runtime, request);
      }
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
      return profiles
        .remove(iso, profileId, {
          ...(runtimeImpl === undefined ? {} : { runtimeImpl }),
          ...(force === true ? { force: true } : {}),
        })
        .catch(wrapProfileError);
    },
    closeAdmin: () => {
      admin.dispose();
    },
    evictKeptDeps: (now) => depsTidy.evict(now),
    magpieCards,
    accountUsage: async (runtimeId, timeoutMs, profile) => {
      if (!isSubscriptionSource(runtimeId)) {
        throw badRequest("Unknown subscription source");
      }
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
      if (runtime.authStatus === undefined) {
        throw new Refused(
          ErrorCode.unknown_runtime,
          `no auth status for ${runtime.id}`,
        );
      }
      return runtime.authStatus(
        availableInstallation(installation, "authStatus"),
        {},
      );
    },
    placesRunning: () => [...running.keys()],
    rustStatus: (checkLatest) =>
      rust(() => detectRustAcceleration({ ...rustOptions, checkLatest })),
    rustInstall: (version) =>
      rust(() => installRustAcceleration({ ...rustOptions, version })),
    rustUpdate: (version) =>
      rust(() => updateRustAcceleration({ ...rustOptions, version })),
    rustRollback: (version) =>
      rust(() => rollbackRustAcceleration({ ...rustOptions, version })),
    rustUninstall: (removeCache) =>
      rust(() => uninstallRustAcceleration({ ...rustOptions, removeCache })),
    artifactPullChunk: (req) => artifactPullChunk(req),
    artifactWriteWorkspace: (req) => artifactWriteWorkspace(req),
  };
}
