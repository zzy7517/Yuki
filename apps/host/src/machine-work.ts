/*
 * One machine, as a rule that works on it asks of it: this host's own, or an SSH host reached by
 * its remote program. `machines.ts` is the table of which machines there are; this is what one of
 * them can be asked, once it is named, and the two adapters below are the only places that know
 * which machine they are. A rule says what a directory of a machine needs — a new project's, a
 * task's worktree — and the machine it names decides how that is done there.
 *
 * The questions are the ones those rules ask, and no others: the machine's path rules, one of its
 * place ops (`places.ts`, the `MachinePlaceOp` seam), git run there, a path taken away, the
 * project at one, a directory added as a project, a task's worktree made or found, and the
 * dependencies a worktree is given. The SSH adapter delegates to `ssh/hosts.ts` (and through it
 * `ssh/remote.ts`); this machine answers with its own place ops and its own git, run here.
 */
import {
  type ArtifactWorkspace,
  pullLocalArtifactChunk,
  readLocalArtifact,
  writeLocalArtifactBase64,
} from "./artifacts/workspace-io";
import { workspaceFile } from "@yuki/reposcan/workspace-file";
import {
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
import type {
  MachinePlaceOp,
  MachinePlaceResults,
  NestedScan,
} from "@yuki/client-contracts";
import type { PathRules } from "@yuki/places";

import {
  captureSnapshot,
  verifyAndRestoreIfMutated,
  type WorkspaceSnapshot,
  checkpointWorkspace,
  depsRoot,
  prepareDeps,
  scanNested,
  type Worktree,
} from "@yuki/reposcan";
import {
  nodeProjectFilesFs,
  workspaceFilesFs,
  walkProjectFiles,
} from "@yuki/reposcan/project-files";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AskGit } from "./git";
import type { MachineRecord } from "./machines";
import type { Places } from "./places";
import type { ProjectRecord, Projects } from "./projects";
import type { SshHostRecord, SshHosts } from "./ssh/hosts";
import { shellQuote } from "./ssh/run";
import { reportedPath, resolveShellRealpath } from "./ssh/shell-places";
import { gitHere, prepareWorktree } from "./tasks/workspace";
import { Refusal } from "@yuki/host-core/wire";

/** A task's worktree, as a machine makes it: what `@yuki/reposcan`'s rules are asked of it. */
export interface WorktreeWanted {
  readonly branchName?: string;
  readonly reservedBranches?: readonly string[];
  readonly baseTaskNumber?: number;
  /** The project's own directory: the checkout the worktree is made of. */
  readonly projectPath: string;
  readonly projectId: string;
  readonly number: number;
  /** What it starts at; nothing resolves the project's default remote branch (or checkout HEAD). */
  readonly base?: string | null | undefined;
  /** Project-configured default branch name, preferred when `base` is omitted. */
  readonly defaultBranch?: string | null | undefined;
  /** The remote bound to this machine's checkout, if any. */
  readonly remoteName?: string;
  /** The branch an earlier run made, when its worktree is gone: made again on it. */
  readonly known?: string | null | undefined;
  /** The task's first project. Another project of the same number takes a marked directory. */
  readonly primary?: boolean | undefined;
  /** A worktree an earlier run left, used while it is still a checkout. */
  readonly place?: string | null | undefined;
}

/** The dependencies a project installs, for a worktree of it. */
export interface DepsWanted {
  readonly projectPath: string;
  readonly worktreePath: string;
  readonly projectId: string;
}

/** One machine, as the rules that work on it ask of it. */
export interface Machine extends ArtifactWorkspace {
  workspaceStatus?(
    req: WorkspaceStatusRequest,
  ): Promise<WorkspaceStatusReply | undefined>;
  workspaceDiff?(
    req: WorkspaceDiffRequest,
  ): Promise<WorkspaceDiffReply | undefined>;
  workspaceDiffBatch?(
    req: WorkspaceDiffBatchRequest,
  ): Promise<WorkspaceDiffBatchReply | undefined>;
  workspacePullRequest?(
    req: WorkspacePullRequestRequest,
  ): Promise<WorkspacePullRequestReply | undefined>;
  workspacePullRequestDiff?(
    req: WorkspacePullRequestDiffRequest,
  ): Promise<WorkspacePullRequestDiffReply>;
  workspacePullRequestDetails?(
    req: WorkspacePullRequestDetailsRequest,
  ): Promise<WorkspacePullRequestDetailsReply | undefined>;
  /** Its rules for its paths and its folders' names (`~`, a drive). */
  rules(): Promise<PathRules>;
  /**
   * One of its place ops (`MachinePlaceOp`), answered there: this machine's own answer, or a
   * host's by its remote program (`places.ts`). What failed is thrown as `Places` throws it.
   */
  place<Op extends MachinePlaceOp>(
    op: Op,
  ): Promise<MachinePlaceResults[Op["op"]]>;
  /** Git run on the machine, as `@yuki/reposcan` asks a machine's own git. */
  git: AskGit;
  /** Take a path away with everything in it: what a rule that failed made, and nothing else. A path that is not there is nothing to say. */
  discard(path: string): Promise<void>;
  /** Remote directory identity for rollback. Missing or unverifiable paths have no identity. */
  directoryIdentity?(path: string): Promise<string | null>;
  /**
   * Physical path of an existing directory on this machine with symlinks resolved, or `null` when
   * the path is invalid, missing, not a directory, or cannot be verified (fail closed).
   */
  readonly realpath: (raw: string) => Promise<string | null>;
  /**
   * Where the directory at a path on this machine is, and whether git knows it: the root of the
   * work tree it is in stands in for a subdirectory, and a path that is not there is refused the
   * way its path rules refuse one.
   */
  directoryAt(raw: string): Promise<{ path: string; repository: boolean }>;
  /** The project of this machine at a path, however the path is spelled; undefined where there is none. */
  projectAt(path: string): Promise<ProjectRecord | undefined>;
  /**
   * A directory of the machine as a project of it: the one there already, or a new row. A
   * subdirectory of a repository is the project of the work tree's root, which the machine finds
   * its own way (`projects.add` here, its remote program's `repos.root` there).
   */
  addProject(input: {
    path: string;
    name?: string | undefined;
  }): Promise<{ record: ProjectRecord; existed: boolean }>;
  /** A directory's files, relative to it, shallow ones first; `limit` stops the walk short. */
  files(
    path: string,
    limit?: number,
    confined?: boolean,
  ): Promise<{ files: string[]; truncated: boolean }>;
  /** The repositories inside one of its directories, for adding several projects at once. */
  scanNested(path: string): Promise<NestedScan>;
  /** A new agent's own directory on the machine: made, and named as the machine writes it. */
  agentHome(id: string): Promise<{ id: string; home: string }>;
  /** Save an independent task workspace when the machine supports it. */
  captureSnapshot?(path: string): Promise<WorkspaceSnapshot>;
  verifyAndRestoreIfMutated?(
    path: string,
    snapshot: WorkspaceSnapshot,
  ): Promise<boolean>;
  checkpoint?(path: string): Promise<void>;
  /** A task's worktree on the machine, made or found. */
  worktree(wanted: WorktreeWanted): Promise<Worktree>;
  /**
   * Give a worktree the dependencies its project installs (`@yuki/reposcan`'s `prepareDeps`),
   * cloned from what an earlier task of the same lockfile left where that is cheap. Nothing on a
   * machine whose own program fills a worktree as it makes it.
   */
  deps(wanted: DepsWanted): Promise<void>;
}

/** The machine an id names, as a rule asks it (`machineAt`). */
export type MachineOf = (machineId: string) => Machine;

/** What the rules need of the host around them, whichever machine they work on. */
export interface MachineDeps {
  /** This host's own machine. */
  primary: MachineRecord;
  /** The place ops of every machine, asked the one way of whichever a call names (`places.ts`). */
  places: Places;
  projects: Projects;
  /** The git program this machine's work runs; a test hands in a scripted one. */
  git: string;
  /** Where this machine's worktrees go (`host.ts`), and the dependency clones with them. */
  worktreesDir: string;
  /** Where this machine keeps an agent's own directory (`host.ts`). */
  agentsHome: string;
  /** The SSH hosts; left out, this host has one machine. */
  ssh?: SshHosts | undefined;
  warn: (message: string) => void;
}

/**
 * The machine `machineId` names: this host's own, or one of its SSH hosts. A machine that is
 * neither is refused as `unknown_machine`, as everywhere a machine is named.
 */
export function machineAt(machineId: string, deps: MachineDeps): Machine {
  if (machineId === deps.primary.id) {
    return here(deps);
  }
  if (deps.ssh === undefined) {
    throw new Refusal("unknown_machine", "this host has one machine", {
      machineId,
    });
  }
  return there(deps.ssh, deps.ssh.requireMachine(machineId), deps);
}

/** This machine: its directories answered here (`@yuki/places`), its git in a child process. */
function here(deps: MachineDeps): Machine {
  const localGit = gitHere(deps.git).ask;
  const localWorkspaceOps: WorkspaceOpsDeps = {
    async git(args, cwd, what, options) {
      const reply = await localGit(args, cwd, what, options?.limitMs);
      return reply.ok
        ? { ok: true, stdout: reply.stdout, said: "" }
        : { ok: false, stdout: "", said: reply.said };
    },
    warn: deps.warn,
  };
  return {
    rules: async () => deps.places.rules,
    place: (op) => deps.places.place(deps.primary.id, op),
    git: localGit,
    // What a failed rule made goes, and a path that is not there is nothing to say (`force`).
    discard: async (path) => {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    },
    realpath: async (raw) => {
      if (raw.includes("\0")) {
        return null;
      }
      const resolved = deps.places.rules.resolve(raw);
      if (!resolved.ok) {
        return null;
      }
      try {
        const canonical = await realpath(resolved.path);
        const info = await stat(canonical);
        return info.isDirectory() ? canonical : null;
      } catch {
        return null;
      }
    },
    directoryAt: async (raw) => {
      const path = await deps.places.directory(raw);
      const found = await deps.projects.probe(path);
      return { path: found.root ?? path, repository: found.repository };
    },
    projectAt: (path) =>
      deps.projects.projectAtSpellings(deps.primary.id, path),
    addProject: async (input) =>
      deps.projects.add({
        machineId: deps.primary.id,
        // The directory as this machine spells it, read as its own path rules read it.
        path: await deps.places.directory(input.path),
        ...(input.name === undefined ? {} : { name: input.name }),
      }),
    workspace: workspaceFile,
    workspaceStatus: (req) => workspaceStatus(req, localWorkspaceOps),
    workspaceDiff: (req) => workspaceDiff(req, localWorkspaceOps),
    workspaceDiffBatch: (req) => workspaceDiffBatch(req, localWorkspaceOps),
    workspacePullRequest: (req) => workspacePullRequest(req, localWorkspaceOps),
    workspacePullRequestDiff: async (req) => {
      const reply = await workspacePullRequestDiff(req, localWorkspaceOps);
      return reply;
    },
    workspacePullRequestDetails: (req) =>
      workspacePullRequestDetails(req, localWorkspaceOps),
    artifactReadLocal: (root, relPath) => readLocalArtifact(root, relPath),
    artifactPullChunk: (req) => pullLocalArtifactChunk(req),
    artifactWriteWorkspace: (req) => writeLocalArtifactBase64(req),
    files: (path, limit, confined) =>
      walkProjectFiles(
        confined === true ? workspaceFilesFs : nodeProjectFilesFs,
        path,
        limit,
      ),
    scanNested: async (path) => scanNested(await deps.places.directory(path)),
    agentHome: async (id) => {
      const home = join(deps.agentsHome, id);
      await mkdir(home, { recursive: true });
      return { id, home };
    },
    captureSnapshot: (path) => captureSnapshot(path, deps.worktreesDir),
    verifyAndRestoreIfMutated: (path, snapshot) =>
      verifyAndRestoreIfMutated(path, snapshot, deps.worktreesDir),
    checkpoint: async (path) => {
      await checkpointWorkspace(path, deps.worktreesDir);
    },
    worktree: (wanted) =>
      prepareWorktree(deps.git, { ...wanted, root: deps.worktreesDir }),
    deps: async (wanted) => {
      await prepareDeps({
        ...wanted,
        cacheRoot: depsRoot(deps.worktreesDir),
        warn: deps.warn,
      });
    },
  };
}

/**
 * An SSH host's machine: its directories and its git over the connection, by its remote program
 * where one runs (`ssh/hosts.ts`).
 */
function there(
  ssh: SshHosts,
  record: SshHostRecord,
  deps: MachineDeps,
): Machine {
  const machineId = record.machineId;
  return {
    rules: () => ssh.rules(record),
    place: (op) => deps.places.place(machineId, op),
    git: async (args, cwd, what, limitMs) => {
      const answer = await ssh.git(machineId, args, cwd, limitMs);
      if (answer.tooMuch === true) {
        return {
          ok: false,
          why: "refused",
          said: what + ": Git output exceeds the remote limit",
        };
      }
      if (answer.missing) {
        return {
          ok: false,
          why: "missing",
          said: `${what}: git is not installed on the host`,
        };
      }
      if (answer.code === 0) {
        return { ok: true, stdout: answer.stdout };
      }
      const said = answer.stderr.trim();
      return {
        ok: false,
        why: answer.timedOut ? "timeout" : "refused",
        said:
          said === ""
            ? `${what} (exit ${answer.code === null ? "nothing" : answer.code})`
            : said,
      };
    },
    // No place op removes anything: what a rule made goes by the host's own shell, as its folders
    // are read where its program does not run. That it did not go is not a failure of the call
    // that is ending.
    discard: async (path) => {
      await ssh
        .run(record, `rm -rf -- ${shellQuote(path)}`)
        .catch(() => undefined);
    },
    directoryIdentity: async (path) => {
      const result = await ssh.run(
        record,
        [
          `p=${shellQuote(path)}`,
          '[ -d "$p" ] && [ ! -L "$p" ] || exit 1',
          'stat -c "%d:%i" "$p" 2>/dev/null || stat -f "%d:%i" "$p"',
        ].join("\n"),
      );
      const value = result.stdout.trim();
      return result.code === 0 && /^\d+:\d+$/u.test(value) ? value : null;
    },
    realpath: async (raw) => {
      if (raw.includes("\0")) {
        return null;
      }
      try {
        const rules = await ssh.rules(record);
        const resolved = rules.resolve(raw);
        if (!resolved.ok) {
          return null;
        }
        const info = await deps.places.place(machineId, {
          op: "resolve",
          path: resolved.path,
        });
        if (!info.exists || !info.directory) {
          return null;
        }
        if (typeof info.realPath === "string" && info.realPath !== "") {
          return reportedPath(info.realPath);
        }
        return await resolveShellRealpath(resolved.path, async (script) => {
          const out = await ssh.run(record, script);
          return out;
        });
      } catch {
        return null;
      }
    },
    directoryAt: async (raw) => {
      const found = await ssh.probe(machineId, raw);
      return { path: found.root, repository: found.repository };
    },
    projectAt: (path) =>
      Promise.resolve(deps.projects.remoteProjectAt(machineId, path)),
    addProject: async (input) => {
      const found = await ssh.probe(machineId, input.path);
      return deps.projects.addRemote({
        machineId,
        path: found.root,
        repository: found.repository,
        ...(input.name === undefined ? {} : { name: input.name }),
      });
    },
    workspace: (op) => ssh.workspace(machineId, op),
    workspaceStatus: (req) => ssh.workspaceStatus(machineId, req),
    workspaceDiff: (req) => ssh.workspaceDiff(machineId, req),
    workspaceDiffBatch: (req) => ssh.workspaceDiffBatch(machineId, req),
    workspacePullRequest: (req) => ssh.workspacePullRequest(machineId, req),
    workspacePullRequestDiff: async (req) => {
      const reply = await ssh.workspacePullRequestDiff(machineId, req);
      return reply;
    },
    workspacePullRequestDetails: (req) =>
      ssh.workspacePullRequestDetails(machineId, req),
    artifactPullChunk: (req, timeoutMs) =>
      ssh.artifactPullChunk(machineId, req, timeoutMs),
    artifactWriteWorkspace: (req, timeoutMs) =>
      ssh.artifactWriteWorkspace(machineId, req, timeoutMs),
    files: (path, limit, confined) =>
      ssh.files(machineId, path, limit, confined),
    // Asked of the machine's program, which asks nothing of ssh when none is joined, and refuses
    // a path that is not a directory of the host before anything is scanned there.
    scanNested: async (path) => {
      ssh.requireProgram(machineId);
      const there = await ssh.resolve(machineId, path);
      if (!there.exists) {
        throw new Refusal(
          "not_found",
          "there is nothing at that path on the host",
          { path: there.path },
        );
      }
      if (!there.directory) {
        throw new Refusal("not_directory", `${there.path} is not a directory`, {
          path: there.path,
        });
      }
      return ssh.scanNested(machineId, there.path);
    },
    agentHome: async (id) => ({
      id,
      home: (await ssh.agentHome(machineId, id)).path,
    }),
    captureSnapshot: (path) =>
      ssh.worktree(machineId, "worktree.captureSnapshot", { path }),
    verifyAndRestoreIfMutated: async (path, snapshot) =>
      (
        await ssh.worktree(machineId, "worktree.verifySnapshot", {
          path,
          snapshot,
        })
      ).mutated,
    checkpoint: async (path) => {
      // A reattached run may still be served by a pre-LayerFS daemon.
      if (
        !ssh
          .requireProgram(machineId)
          .hello.capabilities.includes("worktree.checkpoint")
      ) {
        return;
      }
      await ssh.worktree(machineId, "worktree.checkpoint", { path });
    },
    worktree: (wanted) =>
      ssh.worktree(machineId, "worktree.create", {
        projectPath: wanted.projectPath,
        projectId: wanted.projectId,
        number: wanted.number,
        ...(wanted.branchName !== undefined
          ? { branchName: wanted.branchName }
          : {}),
        ...(wanted.reservedBranches
          ? { reservedBranches: wanted.reservedBranches }
          : {}),
        ...(wanted.baseTaskNumber !== undefined
          ? { baseTaskNumber: wanted.baseTaskNumber }
          : {}),
        // No base is the checkout's HEAD, as it is here: said as nothing, not as a word.
        ...(wanted.base == null ? {} : { base: wanted.base }),
        ...(wanted.remoteName !== undefined && wanted.remoteName !== ""
          ? { remoteName: wanted.remoteName }
          : {}),
        ...(wanted.defaultBranch == null
          ? {}
          : { defaultBranch: wanted.defaultBranch }),
        // The branch an earlier run made: made again on it, were its worktree gone.
        ...(wanted.known == null ? {} : { known: wanted.known }),
        ...(wanted.primary === false ? { primary: false } : {}),
        ...(wanted.place == null || wanted.place === ""
          ? {}
          : { place: wanted.place }),
      }),
    // The program makes the worktree and fills it before it answers (`ssh/hosts.ts`,
    // `worktree`), by the same rules and in its own time.
    deps: async () => undefined,
  };
}
