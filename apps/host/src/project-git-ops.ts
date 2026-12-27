import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DiscoveredCheckoutView,
  PlaceCapabilities,
  ProjectView,
  RustAccelerationMode,
} from "@yuki/client-contracts";
import type { Agents } from "./agents";
import {
  inspectCheckout,
  listMachineRemoteBranches,
  matchRemote,
  pickPrimaryRemoteBranchFailure,
  REMOTE_BRANCHES_TIMEOUT_MS,
  type ClassifiedRemoteBranchFailure,
} from "./git-remotes";
import type { MachineOf } from "./machine-work";
import type { MachineRecord } from "./machines";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Places } from "./places";
import {
  agentOtherMachine,
  type Projects,
  type ProjectCheckoutRecord,
} from "./projects";
import type { SshHosts } from "./ssh/hosts";
import { op, Refusal } from "@yuki/host-core/wire";

export interface ProjectGitOpsDeps {
  readonly wire: Wire;
  readonly projects: Projects;
  readonly agents: Agents;
  readonly places: Places;
  readonly ssh: SshHosts;
  readonly primary: MachineRecord;
  readonly machineOf: MachineOf;
  readonly projectMoved: (directoryChange?: string) => void;
}

/**
 * Add or reuse a cross-machine Git project (`projects.add` with `asGit: true`).
 * If an existing non-deleted Git project already binds the resolved checkout path on `machineId`,
 * returns that project (unarchiving it if archived) instead of creating a duplicate Git project.
 */
export async function addGitProject(
  deps: Pick<
    ProjectGitOpsDeps,
    "projects" | "ssh" | "primary" | "machineOf" | "projectMoved"
  >,
  input: {
    machineId: string;
    path: string;
    name?: string | undefined;
  },
): Promise<{ project: ProjectView; existed: boolean }> {
  const { projects, ssh, primary, machineOf, projectMoved } = deps;
  const { machineId, path, name } = input;
  if (machineId !== primary.id) {
    ssh.requireProgram(machineId);
  }
  const inspected = await inspectCheckout(machineOf(machineId), path);
  if (!inspected.repository) {
    throw new Refusal(
      "not_git_repository",
      "This directory is not a Git repository.",
    );
  }
  const existing = projects
    .list()
    .find(
      (project) =>
        project.mode === "git" &&
        project.checkouts.some(
          (checkout) =>
            checkout.machineId === machineId &&
            checkout.directory.path === inspected.path,
        ),
    );
  if (existing !== undefined) {
    const record = existing.archived
      ? projects.update(existing.id, { archived: false })
      : existing;
    projectMoved(record.id);
    return { project: projects.view(record), existed: true };
  }
  const remote = inspected.remotes.find((one) => one.sanitized !== null);
  if (remote === undefined || remote.sanitized === null) {
    const problem = inspected.remotes.find(
      (one) => one.problem === "remote_has_credentials",
    );
    if (problem !== undefined) {
      throw new Refusal(
        "remote_has_credentials",
        "Remove tokens or passwords from the Git remote URL before creating a Git project.",
      );
    }
    throw new Refusal(
      "no_git_remote",
      "This Git repository has no valid remote URL configured.",
    );
  }
  const created = projects.createGit({
    name: (name?.trim() ?? "") || remote.sanitized.repoName,
    repos: [
      {
        remoteUrl: remote.sanitized.remoteUrl,
        name: remote.sanitized.repoName,
      },
    ],
  });
  const bound = await projects.bindCheckout({
    projectId: created.id,
    repoId: created.repos[0]!.id,
    machineId,
    path: inspected.path,
    remoteName: remote.name,
    remoteUrl: remote.sanitized.remoteUrl,
    canonicalKey: remote.sanitized.canonicalKey,
    defaultBranch: inspected.defaultBranch,
    isRemote: machineId !== primary.id,
  });
  projectMoved(bound.record.id);
  return { project: projects.view(bound.record), existed: false };
}

/** Register cross-machine Git project Wire operations on `projects`. */
export function registerProjectGitOps(deps: ProjectGitOpsDeps): () => void {
  const {
    wire,
    projects,
    agents,
    places,
    ssh,
    primary,
    machineOf,
    projectMoved,
  } = deps;
  const offs = [
    op(wire, "projects", "createGit", (args) => {
      const raw = args.raw("repos");
      if (!Array.isArray(raw)) {
        throw new Refusal(
          "repo_required",
          "A Git project needs at least one repository.",
        );
      }
      const repos = raw.map((item: unknown) => {
        if (typeof item !== "object" || item === null) {
          throw new Refusal(
            "invalid_repo",
            "Each repository must be an object.",
          );
        }
        const obj = item as Record<string, unknown>;
        const remoteUrl =
          typeof obj.remoteUrl === "string" ? obj.remoteUrl : "";
        const defaultBranch =
          typeof obj.defaultBranch === "string"
            ? obj.defaultBranch
            : obj.defaultBranch === null
              ? null
              : undefined;
        const name = typeof obj.name === "string" ? obj.name : undefined;
        return { remoteUrl, defaultBranch, name };
      });
      const project = projects.createGit({
        name: args.optionalString("name"),
        repos,
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(wire, "projects", "addRepo", (args) => {
      const addedRepo = projects.addRepo({
        projectId: args.string("projectId"),
        remoteUrl: args.string("remoteUrl"),
        defaultBranch: args.nullableString("defaultBranch"),
        name: args.optionalString("name"),
      });
      projectMoved(addedRepo.record.id);
      return {
        project: projects.view(addedRepo.record),
        repo: addedRepo.repo,
      };
    }),
    op(wire, "projects", "setDirectoryDefaultBranch", (args) => {
      const branch = args.nullableString("defaultBranch");
      if (branch === undefined) {
        throw new Refusal("bad_args", "Pass a branch name or null.");
      }
      const project = projects.setDirectoryDefaultBranch(
        args.string("projectId"),
        args.string("directoryId"),
        branch,
      );
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(wire, "projects", "updateRepo", (args) => {
      const updatedRepo = projects.updateRepo({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
        name: args.optionalString("name"),
        remoteUrl: args.optionalString("remoteUrl"),
        defaultBranch: args.nullableString("defaultBranch"),
      });
      projectMoved(updatedRepo.record.id);
      return {
        project: projects.view(updatedRepo.record),
        repo: updatedRepo.repo,
      };
    }),
    op(wire, "projects", "removeRepo", (args) => {
      const project = projects.removeRepo({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(
      wire,
      "projects",
      "listRemoteBranches",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode !== "git") {
          throw new Refusal(
            "not_git_project",
            `${project.name} is not a Git project.`,
            { projectId: project.id },
          );
        }
        const repoId = args.string("repoId");
        const repo = project.repos.find((one) => one.id === repoId);
        if (repo === undefined) {
          throw new Refusal(
            "unknown_repo",
            `Repository ${repoId} does not belong to ${project.name}.`,
            { projectId: project.id, repoId },
          );
        }
        const machineNameOf = (machineId: string): string => {
          if (machineId === primary.id) {
            return primary.name;
          }
          const record = ssh.byMachine(machineId);
          return record === undefined
            ? machineId
            : record.label.trim() || record.host;
        };

        const requestedMachineId = args.nullableString("machineId");
        const candidates: string[] = [];
        const addCandidate = (machineId: string): void => {
          if (!candidates.includes(machineId)) {
            candidates.push(machineId);
          }
        };
        const offlineBoundNames: string[] = [];
        const addOfflineBound = (machineId: string): void => {
          const name = machineNameOf(machineId);
          if (!offlineBoundNames.includes(name)) {
            offlineBoundNames.push(name);
          }
        };

        if (requestedMachineId !== undefined && requestedMachineId !== null) {
          machineOf(requestedMachineId);
          if (
            requestedMachineId !== primary.id &&
            !ssh.online(requestedMachineId)
          ) {
            throw new Refusal(
              "machine_offline",
              `Machine ${machineNameOf(requestedMachineId)} is offline.`,
              {
                machineId: requestedMachineId,
                name: machineNameOf(requestedMachineId),
              },
            );
          }
          addCandidate(requestedMachineId);
        } else {
          const repoCheckouts = project.checkouts.filter(
            (one) => one.repoId === repo.id,
          );
          const lastUsed = new Map(
            project.machineConfigs.map((one) => [
              one.machineId,
              one.lastUsedAt ?? 0,
            ]),
          );
          const onlineBound = repoCheckouts
            .filter((one) => {
              if (one.machineId === primary.id || ssh.online(one.machineId)) {
                return true;
              }
              addOfflineBound(one.machineId);
              return false;
            })
            .sort((a, b) => {
              const usedDiff =
                (lastUsed.get(b.machineId) ?? 0) -
                (lastUsed.get(a.machineId) ?? 0);
              if (usedDiff !== 0) {
                return usedDiff;
              }
              const updatedDiff = b.updatedAt - a.updatedAt;
              if (updatedDiff !== 0) {
                return updatedDiff;
              }
              if (a.machineId === primary.id && b.machineId !== primary.id) {
                return -1;
              }
              if (b.machineId === primary.id && a.machineId !== primary.id) {
                return 1;
              }
              return a.machineId.localeCompare(b.machineId);
            });
          for (const one of onlineBound) {
            addCandidate(one.machineId);
          }

          for (const one of project.checkouts) {
            if (one.machineId === primary.id || ssh.online(one.machineId)) {
              addCandidate(one.machineId);
            }
          }
          for (const one of project.machineConfigs) {
            if (one.machineId === primary.id || ssh.online(one.machineId)) {
              addCandidate(one.machineId);
            }
          }
          // Only probe machines explicitly associated with this Git project plus the local primary
          // host; never execute `git ls-remote` on unrelated SSH hosts that have no checkout/config
          // for this project.
          addCandidate(primary.id);
        }

        const boundFor = (
          machineId: string,
        ): ProjectCheckoutRecord | undefined =>
          project.checkouts.find(
            (one) => one.repoId === repo.id && one.machineId === machineId,
          );

        const deadline = Date.now() + 25_000;
        let bestFailure: ClassifiedRemoteBranchFailure | undefined;

        for (let index = 0; index < candidates.length; index += 1) {
          const machineId = candidates[index]!;
          const bound = boundFor(machineId);
          const remaining = deadline - Date.now();
          if (index > 0 && remaining <= 0) {
            break;
          }
          if (machineId !== primary.id && !ssh.online(machineId)) {
            if (bound !== undefined) {
              addOfflineBound(machineId);
            }
            continue;
          }
          const limitMs = Math.min(
            REMOTE_BRANCHES_TIMEOUT_MS,
            Math.max(1000, remaining),
          );
          let scratchDir: string | undefined;
          try {
            const machine = machineOf(machineId);
            const fallbackCwd =
              machineId === primary.id
                ? (scratchDir = await mkdtemp(join(tmpdir(), "yuki-branches-")))
                : (await machine.rules()).home || "/";
            const result = await listMachineRemoteBranches(machine.git, {
              fallbackCwd,
              repoRemoteUrl: repo.remoteUrl,
              ...(bound === undefined
                ? {}
                : {
                    checkout: {
                      path: bound.directory.path,
                      remoteName: bound.remoteName,
                      preferredRemoteUrl: bound.preferredRemoteUrl,
                    },
                  }),
              limitMs,
            });
            if (result.ok) {
              return {
                repoId: repo.id,
                branches: result.branches,
                defaultBranch: result.defaultBranch,
                machineId,
              };
            }
            bestFailure = pickPrimaryRemoteBranchFailure(
              bestFailure,
              result.failure,
            );
          } catch (error) {
            if (bound !== undefined && machineId !== primary.id) {
              addOfflineBound(machineId);
            }
            const detail =
              error instanceof Error ? error.message : String(error);
            bestFailure = pickPrimaryRemoteBranchFailure(bestFailure, {
              code: "remote_branch_failed",
              message: "Could not fetch remote branches.",
              detail: detail.slice(0, 400),
            });
          } finally {
            if (scratchDir !== undefined) {
              await rm(scratchDir, { recursive: true, force: true }).catch(
                () => undefined,
              );
            }
          }
        }

        if (offlineBoundNames.length > 0) {
          throw new Refusal(
            "remote_branch_bound_offline",
            `Bound machine (${offlineBoundNames.join(", ")}) is offline and remote branches could not be fetched from available machines.`,
            {
              machines: offlineBoundNames.join(", "),
              ...(bestFailure?.detail !== undefined &&
              bestFailure?.detail !== ""
                ? { detail: bestFailure.detail }
                : {}),
            },
          );
        }
        const finalFailure = bestFailure ?? {
          code: "remote_branch_failed",
          message: "Could not fetch remote branches.",
          detail: "",
        };
        throw new Refusal(
          finalFailure.code,
          finalFailure.message,
          finalFailure.detail === ""
            ? undefined
            : { detail: finalFailure.detail },
        );
      },
      { unordered: true },
    ),
    op(
      wire,
      "projects",
      "discoverCheckouts",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode !== "git") {
          throw new Refusal(
            "not_git_project",
            `${project.name} is not a Git project.`,
          );
        }
        const machineId = args.nullableString("machineId") ?? primary.id;
        if (machineId !== primary.id) {
          ssh.requireProgram(machineId);
        }
        const machine = machineOf(machineId);
        const rules = await machine.rules();
        const repoByKey = new Map(
          project.repos.map((one) => [one.canonicalKey, one]),
        );

        const candidatePaths = new Map<string, string | null>();
        for (const repo of project.repos) {
          for (const dir of projects.knownDirectoriesByCanonical(
            machineId,
            repo.canonicalKey,
          )) {
            candidatePaths.set(dir.path, dir.id);
          }
        }
        for (const other of projects.list()) {
          if (other.mode === "local" && other.machineId === machineId) {
            for (const dir of other.directories) {
              if (dir.git === true && !candidatePaths.has(dir.path)) {
                candidatePaths.set(dir.path, dir.id);
              }
            }
          }
        }

        const scanRoots = new Set<string>();
        const caps = await machine
          .place<Omit<PlaceCapabilities, "cloneParent">>({ op: "capabilities" })
          .catch(() => undefined);
        const home = caps?.home ?? rules.home;
        if (home) {
          for (const folder of [
            "projects",
            "Developer",
            "code",
            "src",
            "workspace",
            "repos",
          ]) {
            scanRoots.add(rules.join(home, folder));
          }
        }
        if (machineId === primary.id) {
          for (const recent of places.recent().slice(0, 6)) {
            if (recent.parent) {
              scanRoots.add(recent.parent.path);
            }
          }
        }
        for (const root of scanRoots) {
          const found = await machine.scanNested(root).catch(() => undefined);
          if (found === undefined) {
            continue;
          }
          if (found.itself && !candidatePaths.has(root)) {
            candidatePaths.set(root, null);
          }
          for (const nested of found.repositories.slice(0, 40)) {
            if (!candidatePaths.has(nested.path)) {
              candidatePaths.set(nested.path, null);
            }
          }
        }

        const candidates: DiscoveredCheckoutView[] = [];
        const seen = new Set<string>();
        for (const [path, knownDirectoryId] of candidatePaths) {
          const inspected = await inspectCheckout(machine, path, {
            checkClean: true,
          }).catch(() => undefined);
          if (inspected === undefined || !inspected.repository) {
            continue;
          }
          for (const remote of inspected.remotes) {
            if (remote.sanitized === null) {
              continue;
            }
            const repo = repoByKey.get(remote.sanitized.canonicalKey);
            if (repo === undefined) {
              continue;
            }
            const dedup = `${repo.id}\u0000${inspected.path}`;
            if (seen.has(dedup)) {
              continue;
            }
            seen.add(dedup);
            candidates.push({
              repoId: repo.id,
              machineId,
              path: inspected.path,
              display: rules.display(inspected.path),
              remoteName: remote.name,
              remoteUrl: remote.sanitized.remoteUrl,
              canonicalKey: remote.sanitized.canonicalKey,
              branch: inspected.branch,
              clean: inspected.clean,
              knownDirectoryId,
            });
          }
        }
        return { machineId, candidates };
      },
      { unordered: true },
    ),
    op(
      wire,
      "projects",
      "bindCheckout",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode !== "git") {
          throw new Refusal(
            "not_git_project",
            `${project.name} is not a Git project.`,
          );
        }
        const repoId = args.string("repoId");
        const repo = project.repos.find((one) => one.id === repoId);
        if (repo === undefined) {
          throw new Refusal(
            "unknown_repo",
            `Repository ${repoId} does not belong to ${project.name}.`,
            { projectId: project.id, repoId },
          );
        }
        const machineId = args.nullableString("machineId") ?? primary.id;
        if (machineId !== primary.id) {
          ssh.requireProgram(machineId);
        }
        const machine = machineOf(machineId);
        const inspected = await inspectCheckout(machine, args.string("path"));
        if (!inspected.repository) {
          throw new Refusal(
            "not_git_repository",
            "This folder is not a Git repository.",
          );
        }
        const matched = matchRemote(inspected.remotes, repo.canonicalKey);
        if (matched === undefined || matched.sanitized === null) {
          const actual = inspected.remotes.find((one) => one.sanitized !== null)
            ?.sanitized?.canonicalKey;
          if (actual !== undefined) {
            throw new Refusal(
              "remote_mismatch",
              `This directory's remote is ${actual}, which does not match ${repo.canonicalKey}.`,
              { expected: repo.canonicalKey, actual },
            );
          }
          throw new Refusal(
            "no_git_remote",
            `This directory has no remote matching ${repo.canonicalKey}.`,
            { expected: repo.canonicalKey },
          );
        }
        const bound = await projects.bindCheckout({
          projectId: project.id,
          repoId: repo.id,
          machineId,
          path: inspected.path,
          remoteName: matched.name,
          remoteUrl: matched.sanitized.remoteUrl,
          canonicalKey: matched.sanitized.canonicalKey,
          defaultBranch: inspected.defaultBranch,
          preferredRemoteUrl: args.nullableString("preferredRemoteUrl"),
          isRemote: machineId !== primary.id,
        });
        projectMoved(bound.record.id);
        return {
          project: projects.view(bound.record),
          checkout: {
            repoId: bound.checkout.repoId,
            machineId: bound.checkout.machineId,
            directory: projects.directoryView(bound.checkout.directory),
            remoteName: bound.checkout.remoteName,
            preferredRemoteUrl: bound.checkout.preferredRemoteUrl,
            createdAt: bound.checkout.createdAt,
            updatedAt: bound.checkout.updatedAt,
          },
        };
      },
      { unordered: true },
    ),
    op(wire, "projects", "unbindCheckout", (args) => {
      const machineId = args.nullableString("machineId") ?? primary.id;
      const project = projects.unbindCheckout({
        projectId: args.string("projectId"),
        repoId: args.string("repoId"),
        machineId,
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(wire, "projects", "setMachineConfig", (args) => {
      const projectId = args.string("projectId");
      const machineId = args.nullableString("machineId") ?? primary.id;
      machineOf(machineId);
      const defaultAgentId = args.nullableString("defaultAgentId");
      if (defaultAgentId !== undefined && defaultAgentId !== null) {
        const agent = agents.require(defaultAgentId);
        if (agent.systemRole) {
          throw new Refusal("unknown_agent", "Choose a project agent.");
        }
        if ((agent.machineId ?? primary.id) !== machineId) {
          throw agentOtherMachine(agent, machineId);
        }
      }
      const rustAcceleration = args.optionalString("rustAcceleration") as
        | RustAccelerationMode
        | undefined;
      const project = projects.setMachineConfig({
        projectId,
        machineId,
        ...(defaultAgentId === undefined ? {} : { defaultAgentId }),
        ...(rustAcceleration === undefined ? {} : { rustAcceleration }),
      });
      projectMoved(project.id);
      return { project: projects.view(project) };
    }),
    op(
      wire,
      "projects",
      "convertToGit",
      async (args) => {
        const project = projects.require(args.string("projectId"));
        if (project.mode === "git") {
          return { project: projects.view(project) };
        }
        if (project.machineId === null || project.directories.length === 0) {
          throw new Refusal(
            "project_has_no_directory",
            `${project.name} has no directory to convert.`,
            { projectId: project.id },
          );
        }
        if (project.machineId !== primary.id) {
          ssh.requireProgram(project.machineId);
        }
        const machine = machineOf(project.machineId);
        const repos: {
          directoryId: string;
          name: string;
          remoteName: string;
          remoteUrl: string;
          canonicalKey: string;
          defaultBranch: string | null;
        }[] = [];
        for (const dir of project.directories) {
          const inspected = await inspectCheckout(machine, dir.path);
          if (!inspected.repository) {
            throw new Refusal(
              "not_git_repository",
              `${dir.path} is not a Git repository, so this project cannot be converted to a Git project.`,
              { directoryId: dir.id },
            );
          }
          const remote = inspected.remotes.find(
            (one) => one.sanitized !== null,
          );
          if (remote === undefined || remote.sanitized === null) {
            const cred = inspected.remotes.find(
              (one) => one.problem === "remote_has_credentials",
            );
            if (cred !== undefined) {
              throw new Refusal(
                "remote_has_credentials",
                "Remove tokens or passwords from the Git remote URL before converting to a Git project.",
                { directoryId: dir.id },
              );
            }
            throw new Refusal(
              "no_git_remote",
              `${dir.path} has no valid Git remote URL configured.`,
              { directoryId: dir.id },
            );
          }
          repos.push({
            directoryId: dir.id,
            name: remote.sanitized.repoName,
            remoteName: remote.name,
            remoteUrl: remote.sanitized.remoteUrl,
            canonicalKey: remote.sanitized.canonicalKey,
            defaultBranch: inspected.defaultBranch,
          });
        }
        const converted = projects.convertToGit({
          projectId: project.id,
          repos,
        });
        projectMoved(converted.id);
        return { project: projects.view(converted) };
      },
      { unordered: true },
    ),
  ];

  return () => {
    for (const off of offs.reverse()) {
      off();
    }
  };
}
